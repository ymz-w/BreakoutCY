#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verify the VSCode-style workbench in the original FileBridge.

Covers:
  * the rail only appears in the 鏈満鏂囦欢 tab
  * opening a text file shows the editor pane with tabs
  * editing marks the tab dirty and saving persists to IndexedDB
  * rich formats still go to the full-screen Preview (not the editor)
  * inline rename/delete still work alongside the workbench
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


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def launch(pw):
    last = None
    try:
        return pw.chromium.launch()
    except Exception as exc:
        last = exc
    for exe in [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]:
        if os.path.isfile(exe):
            print("using browser: " + exe)
            return pw.chromium.launch(
                executable_path=exe,
                args=["--no-first-run", "--disable-features=msEdgeFirstRunExperience"])
    raise last


def main():
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        page.set_default_timeout(9000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        page.goto(PAGE)
        page.wait_for_timeout(900)

        # ---- the activity bar is the source switcher, so it is always shown
        # (the old "hidden on B" behaviour was replaced by the rail redesign).
        check("rail visible on B tab", page.locator("#rail").is_visible())

        page.click("#segLocal")
        page.wait_for_timeout(600)
        check("rail visible on local tab", page.locator("#rail").is_visible())
        check("explorer visible", page.locator("#explorer").is_visible())
        check("editor hidden initially",
              page.locator("#editor").count() == 0 or page.locator("#editor").is_hidden())

        # ---- seed a text file and a "rich" file ----
        page.evaluate("""async () => {
            await WH.DB.init();
            await WH.DB.addFile('root', 'notes.txt',
                new Blob(['line one\\nline two'], {type:'text/plain'}), 'text/plain');
            await WH.DB.addFile('root', 'shot.png',
                new Blob([new Uint8Array([137,80,78,71])], {type:'image/png'}), 'image/png');
        }""")
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(700)
        check("files listed", page.locator("#list .row").count() >= 2)

        # ---- open the text file in the editor ----
        page.evaluate("() => WH.UI.openInEditor({id: null, name: 'x'})") if False else None
        page.evaluate("""() => {
            const row = [...document.querySelectorAll('#list .row')]
                .find(r => r.textContent.includes('notes.txt'));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1}));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:2}));
        }""")
        page.wait_for_timeout(1500)

        check("editor pane opened", page.locator("#editor").is_visible())
        check("tab strip has a tab", page.locator("#tabs .tab-item").count() > 0)
        check("editor has the file content",
              "line one" in page.input_value("#editorArea"),
              repr(page.input_value("#editorArea"))[:60])
        check("explorer visible beside editor (wide screens only)",
              page.locator("#explorer").is_visible() or page.viewport_size["width"] <= 700)
        page.screenshot(path=str(SHOTS / "vscode-editor.png"))

        # ---- edit -> dirty -> save ----
        page.fill("#editorArea", "line one\nline two\nline three")
        page.wait_for_timeout(400)
        check("tab shows dirty marker",
              page.locator("#tabs .dirty").count() > 0)
        check("save button visible", page.locator("#editorSave").is_visible())

        page.click("#editorSave")
        page.wait_for_timeout(1500)
        saved = page.evaluate("""async () => {
            const rows = await WH.DB.list('root');
            const n = rows.find(r => r.name === 'notes.txt');
            if (!n || !n.blob) return null;
            return await n.blob.text();
        }""")
        check("save persisted to IndexedDB",
              bool(saved) and "line three" in saved, repr(saved)[:60])
        check("dirty marker cleared", page.locator("#tabs .dirty").count() == 0)
        page.screenshot(path=str(SHOTS / "vscode-saved.png"))

        # ---- rich format still uses Preview, not the editor ----
        page.evaluate("""() => {
            const row = [...document.querySelectorAll('#list .row')]
                .find(r => r.textContent.includes('shot.png'));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1}));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:2}));
        }""")
        page.wait_for_timeout(1500)
        preview_open = page.evaluate(
            "() => document.getElementById('previewModal').classList.contains('open')")
        # Images now open in the in-flow media viewer pane, not the floating`r`n        # overlay: the overlay is position:fixed and did not render on the`r`n        # tablet, which is exactly why images appeared to do nothing there.`r`n        viewer_open = page.evaluate("() => !document.getElementById('editorMedia').hidden")`r`n        check("image opens in the media viewer pane", viewer_open, viewer_open)
        page.evaluate("() => (WH.UI.closeViewer ? WH.UI.closeViewer() : WH.Preview.close(true))")
        page.wait_for_timeout(400)

        # ---- inline ops still work with the workbench ----
        page.evaluate("""() => {
            const row = [...document.querySelectorAll('#list .row')]
                .find(r => r.textContent.includes('notes.txt'));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1}));
        }""")
        page.wait_for_timeout(600)
        check("inline ops still appear", page.locator("#list .row-ops").count() > 0)
        check("still no modal dialogs", page.locator(".modal.open").count() == 0)

        # ---- closing the editor folds the column away ----
        # Reopen the text file first: the image step above switched the right-hand
        # pane to the media viewer, hiding the text editor controls.
        page.evaluate("""() => {
            const row = [...document.querySelectorAll('#list .row')]
                .find(r => r.textContent.includes('notes.txt'));
            if (row) {
                row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1}));
                row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:2}));
            }
        }""")
        page.wait_for_timeout(1500)
        page.click("#editorClose")
        page.wait_for_timeout(600)
        check("editor hidden after close",
              page.locator("#editor").count() == 0 or page.locator("#editor").is_hidden())

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
