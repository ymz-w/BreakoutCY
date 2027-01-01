#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Real-browser checks for the 2027-01 FileBridge iteration.

  * deep search honours the fb.searchDepth setting (0..20);
  * multi-select batch delete removes selected folders + their subtrees
    atomically from IndexedDB and leaves other rows alone;
  * image viewer shows < > arrows in normal mode, follows the current sort
    order, disables the ends and hides the arrows in fullscreen mode.

Run: python test_iteration3_browser.py
"""
import os
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def launch(pw):
    for exe in [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]:
        if os.path.isfile(exe):
            return pw.chromium.launch(executable_path=exe, args=["--no-first-run"])
    return pw.chromium.launch()


def main():
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 1000, "height": 900})
        page.set_default_timeout(60000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="domcontentloaded")
        page.wait_for_timeout(900)

        ids = page.evaluate("""async () => {
            await WH.DB.init();
            var d1 = await WH.DB.createFolder('root', 'deep-one');
            var f1 = await WH.DB.addFile(d1.id, 'needle-1.txt', new Blob(['1']), 'text/plain');
            var d2 = await WH.DB.createFolder(d1.id, 'deep-two');
            var f2 = await WH.DB.addFile(d2.id, 'needle-2.txt', new Blob(['2']), 'text/plain');
            var d3 = await WH.DB.createFolder(d2.id, 'deep-three');
            var f3 = await WH.DB.addFile(d3.id, 'needle-3.txt', new Blob(['3']), 'text/plain');
            var rf = await WH.DB.addFile('root', 'needle-root.txt', new Blob(['r']), 'text/plain');
            var img64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlK2p8AAAAASUVORK5CYII=';
            function png(name) {
                var bin = atob(img64), u = new Uint8Array(bin.length);
                for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
                return WH.DB.addFile('root', name, new Blob([u], {type: 'image/png'}), 'image/png');
            }
            await png('b-pic.png'); await png('a-pic.png'); await png('c-pic.png');
            return {d1: d1.id, f1: f1.id, f2: f2.id, f3: f3.id, rf: rf.id};
        }""")
        page.click("#segLocal")
        page.wait_for_timeout(500)
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(400)

        # ------------------------------------------------ deep search + depth
        page.evaluate("""() => {
            localStorage.setItem('fb.searchDepth', '2');
            WH.UI.openSettings();
            var shown = document.querySelector('#setSearchDepth').value;
            WH.UI.closeSheets();
            window.__depthShown = shown;
            WH.UI.toggleSearch(true);
            var i = document.querySelector('#searchInput');
            i.value = 'needle';
            i.dispatchEvent(new Event('input', {bubbles: true}));
        }""")
        page.wait_for_timeout(700)
        names2 = page.locator("#list .row-name").all_inner_texts()
        check("settings exposes the current search depth", page.evaluate("window.__depthShown") == "2")
        check("depth 2 finds current folder + two levels below, not level 3",
              sorted(names2) == sorted(["needle-root.txt", "needle-1.txt", "needle-2.txt"]), names2)
        meta = page.locator("#list .row", has_text="needle-2.txt").locator(".row-meta").inner_text()
        check("deep result shows which folder it lives in", "deep-one" in meta and "deep-two" in meta, meta)

        page.evaluate("""() => {
            WH.UI.el.setSearchDepth.value = '3';
            WH.UI.saveSearchDepth(true);
        }""")
        page.wait_for_timeout(700)
        names3 = page.locator("#list .row-name").all_inner_texts()
        check("raising depth to 3 includes the level-3 hit", "needle-3.txt" in names3 and len(names3) == 4, names3)

        # ------------------------------------------ multi-select batch delete
        page.evaluate("() => { WH.UI.toggleSearch(false); WH.UI.loadLocal('root'); }")
        page.wait_for_timeout(500)
        page.evaluate("() => WH.UI.toggleSelectMode(true)")
        page.wait_for_timeout(100)
        page.evaluate("""(ids) => {
            const A = WH.UI;
            const targets = A.entries.filter(e => e.id === ids[0] || e.id === ids[1]);
            targets.forEach(e => A.toggleSelect(e, A.rowKey(e), A._rowIndex[A.rowKey(e)]));
        }""", [ids["d1"], ids["rf"]])
        page.wait_for_timeout(100)
        actions = page.inner_text("#selectActions")
        check("multi-select action bar offers delete", "删除" in actions, actions.replace("\n", " | "))
        page.evaluate("() => WH.UI.startBatchDelete(WH.UI.selectedEntries())")
        confirm = page.inner_text("#selectConfirm")
        check("batch delete asks for in-place confirmation and warns about folders",
              "确认删除 2 项" in confirm and "全部内容" in confirm, confirm.replace("\n", " | "))
        page.evaluate("() => WH.UI.doBatchDelete()")
        page.wait_for_timeout(900)
        left = page.evaluate("""async (ids) => {
            const a = [];
            for (const id of ids) { a.push(!!(await WH.DB.get(id))); }
            return a;
        }""", [ids["d1"], ids["f1"], ids["f2"], ids["f3"], ids["rf"]])
        check("batch delete removes every selected subtree node in one operation",
              left == [False, False, False, False, False], left)
        remaining = page.locator("#list .row-name").all_inner_texts()
        check("unselected images remain after batch delete",
              sorted(remaining) == ["a-pic.png", "b-pic.png", "c-pic.png"], remaining)
        check("batch delete leaves multi-select mode", not page.evaluate("WH.UI.selectMode"))

        # ------------------------------------------------- image paging arrows
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(500)
        page.evaluate("() => WH.UI.setSort('name', 'asc')")
        page.wait_for_timeout(200)
        page.evaluate("""async () => {
            const e = WH.UI.entries.find(x => x.name === 'a-pic.png');
            await WH.UI.previewLocal(e);
        }""")
        page.wait_for_timeout(500)
        start = page.evaluate("""() => {
            const b = document.querySelector('.image-nav.image-next');
            const p = document.querySelector('.image-nav.image-prev');
            return {prev: !!p, next: !!b, prevDisabled: p && p.disabled,
                    nextDisabled: b && b.disabled, title: document.querySelector('#mediaPath').textContent,
                    nav: p ? getComputedStyle(p).display : null};
        }""")
        check("normal image viewer shows < and > on both sides",
              start["prev"] and start["next"] and start["nav"] != "none", start)
        check("first image disables previous and enables next",
              start["prevDisabled"] and not start["nextDisabled"] and start["title"] == "a-pic.png", start)
        page.click(".image-nav.image-next")
        page.wait_for_timeout(500)
        mid = page.evaluate("""() => ({
            title: document.querySelector('#mediaPath').textContent,
            prev: document.querySelector('.image-nav.image-prev').disabled,
            next: document.querySelector('.image-nav.image-next').disabled
        })""")
        check("next follows the current name sort (a -> b -> c)",
              mid == {"title": "b-pic.png", "prev": False, "next": False}, mid)
        page.click(".image-nav.image-next")
        page.wait_for_timeout(500)
        last = page.evaluate("""() => ({
            title: document.querySelector('#mediaPath').textContent,
            prev: document.querySelector('.image-nav.image-prev').disabled,
            next: document.querySelector('.image-nav.image-next').disabled
        })""")
        check("last image disables next and previous goes back",
              last == {"title": "c-pic.png", "prev": False, "next": True}, last)
        page.evaluate("() => WH.UI.toggleViewerFullscreen()")
        page.wait_for_timeout(200)
        fs_nav = page.evaluate("() => getComputedStyle(document.querySelector('.image-nav')).display")
        check("fullscreen / focus mode hides the paging arrows", fs_nav == "none", fs_nav)
        page.evaluate("() => WH.UI.toggleViewerFullscreen()")
        page.wait_for_timeout(200)
        normal_nav = page.evaluate("() => getComputedStyle(document.querySelector('.image-nav')).display")
        check("leaving fullscreen shows the arrows again", normal_nav != "none", normal_nav)

        check("no uncaught page errors", not errors, errors[:3])
        browser.close()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
