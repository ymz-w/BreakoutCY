#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Real-browser checks for the 2026-12 file-bridge iteration.

Covers the pieces that only a real browser can prove:
  * local IndexedDB row meta shows createdAt (load time);
  * sorting UI (type/time/name + asc/desc);
  * list scroll position retention (parent kept, exited child dropped);
  * scroll-to-bottom puts the last row at the top;
  * text editor/reader line-background + scroll-past-end structure;
  * zip/7z compress/extract from a file:// page, including passwords.
"""
import os
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()
SHOTS = BASE / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def launch(pw):
    try:
        return pw.chromium.launch()
    except Exception:
        for exe in [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ]:
            if os.path.isfile(exe):
                return pw.chromium.launch(
                    executable_path=exe,
                    args=["--no-first-run", "--disable-features=msEdgeFirstRunExperience"])
        raise


def main():
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 800, "height": 900})
        page.set_default_timeout(60000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="domcontentloaded")
        page.wait_for_timeout(900)

        ids = page.evaluate("""async () => {
            await WH.DB.init();
            var docs = await WH.DB.createFolder('root', 'docs');
            await WH.DB.addFile(docs.id, 'a.txt',
                new Blob(['alpha\\n\\nbeta'], {type:'text/plain'}), 'text/plain');
            var sub = await WH.DB.createFolder(docs.id, 'sub');
            await WH.DB.addFile(sub.id, 'b.txt',
                new Blob(['nested'], {type:'text/plain'}), 'text/plain');
            var many = await WH.DB.createFolder('root', 'many');
            for (var i = 1; i <= 40; i++) {
                await WH.DB.addFile(many.id, 'file' + String(i).padStart(2, '0') + '.txt',
                    new Blob(['x' + i], {type:'text/plain'}), 'text/plain');
            }
            var inner = await WH.DB.createFolder(many.id, 'inner');
            await WH.DB.addFile(inner.id, 'inside.txt',
                new Blob(['in'], {type:'text/plain'}), 'text/plain');
            await WH.DB.addFile('root', 'secret.txt',
                new Blob(['compress me'], {type:'text/plain'}), 'text/plain');
            return { docs: docs.id, sub: sub.id, many: many.id, inner: inner.id };
        }""")

        page.click("#segLocal")
        page.wait_for_timeout(600)
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(500)

        # ------------------------------------------------ local time + sort
        meta = page.locator(".row", has_text="secret.txt").locator(".row-meta").inner_text()
        check("IndexedDB row shows its load time", "20" in meta and "-" in meta, meta)

        page.evaluate("() => WH.UI.setSort('name', 'asc')")
        page.wait_for_timeout(200)
        names = page.locator("#list .row-name").all_inner_texts()
        check("default name sort puts folders first", names[:2] == ["docs", "many"], names)
        page.evaluate("() => WH.UI.setSort('name', 'desc')")
        page.wait_for_timeout(200)
        names = page.locator("#list .row-name").all_inner_texts()
        check("descending sort reverses files and keeps folders first",
              names[:2] == ["many", "docs"], names)
        page.click("#sortBtn")
        page.wait_for_timeout(150)
        check("sort bar is shown when the sort button is used",
              page.locator("#sortBar").is_visible() and
              page.locator("#sortKeys [data-sort-key='name']").get_attribute("class").find("active") != -1)
        page.evaluate("() => WH.UI.setSort('name', 'asc')")
        page.wait_for_timeout(200)

        # ------------------------------------------------ scroll retention
        page.evaluate("(id) => WH.UI.loadLocal(id)", ids["many"])
        page.wait_for_timeout(500)
        page.evaluate("() => { document.getElementById('list').scrollTop = 250; }")
        page.wait_for_timeout(150)
        page.evaluate("(id) => WH.UI.loadLocal(id)", ids["inner"])
        page.wait_for_timeout(500)
        child_scroll = page.evaluate("() => document.getElementById('list').scrollTop")
        check("entering a child starts at the top", child_scroll == 0, child_scroll)
        page.click("#upBtn")
        page.wait_for_timeout(600)
        parent_scroll = page.evaluate("() => document.getElementById('list').scrollTop")
        check("going back restores the parent scroll position", abs(parent_scroll - 250) <= 3, parent_scroll)
        pruned = page.evaluate("""() => {
            var keys = Object.keys(WH.UI.scrollPos);
            return keys.filter(k => k.indexOf('|') >= 0 && k.endsWith('inner'));
        }""")
        check("the exited child's saved position is dropped", not pruned, pruned)

        # --------------------------------------------- bottom = last at top
        check("last row can be scrolled to the top of the list", page.evaluate("""() => {
            const list = document.getElementById('list');
            list.scrollTop = list.scrollHeight;
            const rows = list.querySelectorAll('.row');
            const last = rows[rows.length - 1];
            if (!last) { return false; }
            const a = list.getBoundingClientRect();
            const b = last.getBoundingClientRect();
            return Math.abs((b.top - a.top)) <= 6;
        }"""))

        # --------------------------------------------- text editor paper
        page.evaluate("""async () => {
            const docs = await WH.DB.resolvePath('docs');
            const n = (await WH.DB.list(docs)).filter(x => x.name === 'a.txt')[0];
            WH.UI.openInEditor({ id: n.id, name: n.name, type: n.type, mime: n.mime });
        }""")
        page.wait_for_timeout(700)
        colors = page.evaluate("""() => {
            const area = document.getElementById('editorArea');
            const paper = document.getElementById('editorPaper');
            const body = document.getElementById('editorBody');
            const cs = getComputedStyle;
            return {
                area: cs(area).backgroundColor,
                paper: cs(paper).backgroundColor,
                body: cs(body).backgroundColor,
                paddingBottom: parseFloat(cs(area).paddingBottom),
                paperHeight: parseFloat(cs(paper).height),
            };
        }""")
        check("editor wrapper is pure black and the paper carries the editor colour",
              colors["body"] == "rgb(0, 0, 0)" and colors["paper"] == "rgb(27, 27, 27)" and
              colors["area"] in ("rgba(0, 0, 0, 0)", "transparent"), colors)
        check("editor has scroll-past-end padding so the last line can reach the top",
              colors["paddingBottom"] > 100 and colors["paperHeight"] > 0, colors)
        page.click("#editorClose")
        page.wait_for_timeout(300)

        # --------------------------------------------- text reader paper
        page.evaluate("""async () => {
            const kids = await WH.DB.list('root');
            const sec = kids.filter(n => n.name === 'secret.txt')[0];
            await WH.UI.previewLocal({ id: sec.id, name: sec.name, type: sec.type, mime: sec.mime });
        }""")
        page.wait_for_selector(".text-view", timeout=8000)
        page.wait_for_timeout(250)
        pane_colors = page.evaluate("""() => {
            const pre = document.querySelector('.text-view');
            const wrap = document.querySelector('.text-view-wrap');
            const tail = document.querySelector('.text-view-tail');
            if (!pre) { return null; }
            return {
                pre: getComputedStyle(pre).backgroundColor,
                wrap: getComputedStyle(wrap).backgroundColor,
                tail: parseFloat(getComputedStyle(tail).height),
            };
        }""")
        check("text reader keeps normal editor colour on lines and black filler",
              pane_colors and pane_colors["pre"] == "rgb(27, 27, 27)" and
              pane_colors["wrap"] == "rgb(0, 0, 0)" and pane_colors["tail"] > 0, pane_colors)
        page.click("#mediaClose")
        page.wait_for_timeout(300)

        # ------------------------------------------------------- zip / 7z
        archive_info = page.evaluate("""async () => {
            const kids = await WH.DB.list('root');
            const secret = kids.filter(n => n.name === 'secret.txt')[0];
            const docs = kids.filter(n => n.name === 'docs')[0];
            const r1 = await WH.Archive.compressLocal(secret, { format: 'zip', name: 'secret.zip', password: 'pw-zip' });
            const r2 = await WH.Archive.compressLocal(secret, { format: '7z', name: 'secret.7z', password: 'pw-7z' });
            const r3 = await WH.Archive.compressLocal(docs, { format: 'zip', name: 'docs.zip' });
            const outZip = await WH.DB.createFolder('root', 'out_zip');
            const out7z = await WH.DB.createFolder('root', 'out_7z');
            const outDocs = await WH.DB.createFolder('root', 'out_docs');
            const zipNode = (await WH.DB.list('root')).filter(n => n.name === 'secret.zip')[0];
            const z7 = (await WH.DB.list('root')).filter(n => n.name === 'secret.7z')[0];
            const dz = (await WH.DB.list('root')).filter(n => n.name === 'docs.zip')[0];
            let wrong = '';
            try {
                await WH.Archive.extractLocal(zipNode, { targetId: outZip.id, password: 'WRONG' });
            } catch (e) { wrong = e.message; }
            const afterWrong = await WH.DB.list(outZip.id);
            const zc = await WH.Archive.extractLocal(zipNode, { targetId: outZip.id, password: 'pw-zip' });
            const sc = await WH.Archive.extractLocal(z7, { targetId: out7z.id, password: 'pw-7z' });
            const dc = await WH.Archive.extractLocal(dz, { targetId: outDocs.id, password: '' });
            const read = async (parent, name) => {
                const hit = (await WH.DB.list(parent)).filter(n => n.name === name)[0];
                return hit ? await WH.DB.blobOf(await WH.DB.get(hit.id)).text() : null;
            };
            const docsRoot = (await WH.DB.list(outDocs.id)).filter(n => n.name === 'docs')[0];
            const docsSub = docsRoot ? (await WH.DB.list(docsRoot.id)).filter(n => n.name === 'sub')[0] : null;
            return {
                created: [r1.name, r2.name, r3.name],
                wrong: wrong,
                afterWrongCount: afterWrong.length,
                zipText: await read(outZip.id, 'secret.txt'),
                sevenText: await read(out7z.id, 'secret.txt'),
                docsText: docsRoot ? await read(docsRoot.id, 'a.txt') : null,
                nestedText: docsSub ? await read(docsSub.id, 'b.txt') : null,
                counts: [zc, sc, dc],
            };
        }""")
        check("zip and 7z archives are created beside their sources",
              archive_info["created"] == ["secret.zip", "secret.7z", "docs.zip"],
              archive_info["created"])
        check("wrong extraction password is reported clearly",
              "密码" in archive_info["wrong"] and archive_info["afterWrongCount"] == 0,
              archive_info["wrong"])
        check("zip extracts with the correct password",
              archive_info["zipText"] == "compress me", archive_info["zipText"])
        check("7z extracts with the correct password",
              archive_info["sevenText"] == "compress me", archive_info["sevenText"])
        check("folder archive keeps its nested structure",
              archive_info["docsText"] == "alpha\n\nbeta" and
              archive_info["nestedText"] == "nested",
              [archive_info["docsText"], archive_info["nestedText"]])

        # ------------------------------------------- archive UI wiring
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(500)
        page.evaluate("""() => {
            const row = [...document.querySelectorAll('.row')].find(r =>
                r.querySelector('.row-name').textContent === 'secret.zip');
            row.querySelector('.row-btn.more').click();
        }""")
        page.wait_for_selector("#actionSheet.open", timeout=5000)
        page.locator("#actionList .action-item", has_text="解压…").click()
        page.wait_for_selector(".row-ops.extract", timeout=5000)
        page.wait_for_timeout(250)
        check("extract bar defaults to the current folder, asks for a password and lists subfolders",
              page.locator(".row-ops.extract .ops-path").inner_text() == "/本机文件" and
              page.locator(".row-ops.extract input[placeholder*='解压密码']").count() == 1 and
              page.locator(".row-ops.extract .ops-dir", has_text="out_zip").count() >= 1,
              page.locator(".row-ops.extract").inner_text()[:160])
        page.locator(".row-ops.extract .ops-dir", has_text="out_zip").first.click()
        page.wait_for_timeout(350)
        check("extract target can be changed to a chosen subfolder",
              page.locator(".row-ops.extract .ops-path").inner_text() == "/本机文件/out_zip",
              page.locator(".row-ops.extract .ops-path").inner_text())
        page.locator(".row-ops.extract .ops-cancel").click()
        page.wait_for_timeout(200)

        page.evaluate("""() => {
            const row = [...document.querySelectorAll('.row')].find(r =>
                r.querySelector('.row-name').textContent === 'secret.txt');
            row.querySelector('.row-btn.more').click();
        }""")
        page.wait_for_selector("#actionSheet.open", timeout=5000)
        page.locator("#actionList .action-item", has_text="压缩为 ZIP / 7z…").click()
        page.wait_for_selector(".row-ops.compress", timeout=5000)
        page.locator(".row-ops.compress input.ops-input").nth(0).fill("ui_secret.7z")
        page.locator(".row-ops.compress button", has_text="7Z").click()
        page.wait_for_timeout(100)
        page.locator(".row-ops.compress button", has_text="开始压缩").click()
        for _ in range(150):
            if page.evaluate("""async () => {
                const kids = await WH.DB.list('root');
                return kids.some(n => n.name === 'ui_secret.7z');
            }"""):
                break
            page.wait_for_timeout(200)
        compressed = page.evaluate("""async () => {
            const hit = (await WH.DB.list('root')).filter(n => n.name === 'ui_secret.7z')[0];
            return hit ? { name: hit.name, type: hit.type, size: hit.size } : null;
        }""")
        check("compress bar creates the chosen 7z beside the source",
              bool(compressed) and compressed.get("type") == "file" and compressed.get("size", 0) > 0,
              compressed)

        # --------------------------------------------- audio MIME repair
        audio_nodes = page.evaluate("""async () => {
            await WH.DB.addFile('root', 'silent.m4a',
                new Blob([new Uint8Array([1,2,3])], {type: ''}), '');
            await WH.DB.addFile('root', 'silent.mp3',
                new Blob([new Uint8Array([4,5,6])], {type: 'application/octet-stream'}),
                'application/octet-stream');
            await WH.DB.addFile('root', 'wrongmime.m4a',
                new Blob([new Uint8Array([7,8,9])], {type: 'video/mp4'}), 'video/mp4');
            const kids = await WH.DB.list('root');
            const m4a = kids.filter(n => n.name === 'silent.m4a')[0];
            const mp3 = kids.filter(n => n.name === 'silent.mp3')[0];
            const wrong = kids.filter(n => n.name === 'wrongmime.m4a')[0];
            await WH.UI.previewLocal({ id: wrong.id, name: wrong.name, type: wrong.type, mime: wrong.mime });
            return { m4a: m4a.mime, mp3: mp3.mime };
        }""")
        page.wait_for_selector("#mediaBody audio", timeout=8000)
        audio_ui = page.evaluate("""async () => {
            const a = document.querySelector('#mediaBody audio');
            if (!a) { return null; }
            const r = a.getBoundingClientRect();
            const blob = await (await fetch(a.src)).blob();
            return { mime: blob.type, w: r.width, h: r.height, controls: a.controls };
        }""")
        check("mp3/m4a store their real audio MIME types",
              audio_nodes["m4a"] == "audio/mp4" and audio_nodes["mp3"] == "audio/mpeg",
              audio_nodes)
        check("the audio element receives an audio/* blob even when the stored type was video/mp4 or octet-stream",
              audio_ui and audio_ui["mime"] == "audio/mp4", audio_ui)
        check("the audio player has a visible width and controls (not a 0px flex item)",
              audio_ui and audio_ui["controls"] and audio_ui["w"] > 100 and audio_ui["h"] > 20,
              audio_ui)
        page.click("#mediaClose")
        page.wait_for_timeout(300)

        # ------------------------------------- archive preview -> extract page
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(450)
        page.evaluate("""async () => {
            const zip = (await WH.DB.list('root')).filter(n => n.name === 'secret.zip')[0];
            await WH.UI.previewLocal({ id: zip.id, name: zip.name, type: zip.type, mime: zip.mime });
        }""")
        page.wait_for_selector("#mediaBody .preview-message button", timeout=8000)
        check("zip preview offers an extract button",
              page.locator("#mediaBody .preview-message button", has_text="解压…").count() == 1)
        page.locator("#mediaBody .preview-message button", has_text="解压…").click()
        page.wait_for_selector(".row-ops.extract", timeout=5000)
        check("extract from preview closes the viewer and opens the list extract bar",
              page.locator("#editorMedia").is_hidden() and
              page.locator(".row-ops.extract .ops-path").inner_text() == "/本机文件",
              page.locator(".row-ops.extract .ops-path").inner_text())
        page.locator(".row-ops.extract .ops-cancel").click()
        page.wait_for_timeout(200)

        # --------------------------------------- single tap reuses the row DOM
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(450)
        same_row = page.evaluate("""() => {
            WH.UI.closeOps();
            const row = document.querySelector('#list .row');
            if (!row) { return false; }
            window.__fbRowRef = row;
            row.click();
            return true;
        }""")
        page.wait_for_timeout(500)
        kept = page.evaluate("""() => ({
            same: document.querySelector('#list .row') === window.__fbRowRef,
            ops: !!document.querySelector('.row-ops[data-row-ops="1"]'),
        })""")
        check("single-tap inline ops no longer rebuild all rows",
              same_row and kept["same"] and kept["ops"], kept)
        page.evaluate("() => WH.UI.closeOps()")

        # ------------------------------------------ multi-select batch compress
        page.click("#selectBtn")
        page.wait_for_timeout(250)
        check("multi-select mode shows the batch bar and row checkboxes",
              page.locator("#selectBar").is_visible() and
              page.locator("#list .row .row-check").count() > 0)
        page.evaluate("""() => {
            for (const name of ['secret.txt', 'secret.7z']) {
                const row = [...document.querySelectorAll('.row')].find(r =>
                    r.querySelector('.row-name').textContent === name);
                if (row) { row.click(); }
            }
        }""")
        page.wait_for_timeout(200)
        check("batch bar reports two selected items",
              page.locator("#selectCount").inner_text() == "已选 2 项",
              page.locator("#selectCount").inner_text())
        actions_text = page.locator("#selectActions").inner_text()
        check("local batch bar offers import/export/move/compress",
              "导入到" in actions_text and "导出" in actions_text and
              "移动到" in actions_text and "压缩为 ZIP" in actions_text and
              "压缩为 7z" in actions_text, actions_text)
        page.locator("#selectActions button", has_text="压缩为 ZIP").click()
        page.wait_for_selector(".row-ops.compress", timeout=5000)
        page.locator(".row-ops.compress input.ops-input").nth(0).fill("batch_selected.zip")
        page.locator(".row-ops.compress button", has_text="开始压缩").click()
        for _ in range(150):
            if page.evaluate("""async () => {
                const kids = await WH.DB.list('root');
                return kids.some(n => n.name === 'batch_selected.zip');
            }"""):
                break
            page.wait_for_timeout(200)
        batch_info = page.evaluate("""async () => {
            const kids = await WH.DB.list('root');
            const archive = kids.filter(n => n.name === 'batch_selected.zip')[0];
            if (!archive) { return null; }
            const out = await WH.DB.createFolder('root', 'batch_out');
            await WH.Archive.extractLocal(archive, { targetId: out.id, password: '' });
            const roots = (await WH.DB.list(out.id)).map(n => n.name).sort();
            return { roots: roots, selectedMode: WH.UI.selectMode,
                     selectBarHidden: document.getElementById('selectBar').hidden };
        }""")
        check("batch compression puts each selected item at the archive root (no extra root folder)",
              batch_info is not None and batch_info["roots"] == ["secret.7z", "secret.txt"],
              batch_info)
        check("batch operation leaves multi-select mode",
              batch_info is not None and batch_info["selectedMode"] is False and
              batch_info["selectBarHidden"] is True, batch_info)

        # --------------------------------------------- multi-select batch move
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(450)
        page.click("#selectBtn")
        page.wait_for_timeout(200)
        page.evaluate("""() => {
            for (const name of ['secret.zip', 'secret.7z']) {
                const row = [...document.querySelectorAll('.row')].find(r =>
                    r.querySelector('.row-name').textContent === name);
                if (row) { row.click(); }
            }
        }""")
        page.wait_for_timeout(150)
        page.locator("#selectActions button", has_text="移动到…").click()
        page.wait_for_selector(".row-ops.move .ops-dir", timeout=5000)
        page.locator(".row-ops.move .ops-dir", has_text="out_zip").first.click()
        page.wait_for_timeout(400)
        page.locator(".row-ops.move button", has_text="移到这里").click()
        for _ in range(100):
            moved_ok = page.evaluate("""async () => {
                const rootKids = await WH.DB.list('root');
                const out = rootKids.filter(n => n.name === 'out_zip')[0];
                if (!out) { return false; }
                const names = (await WH.DB.list(out.id)).map(n => n.name);
                return names.includes('secret.zip') && names.includes('secret.7z') &&
                    !rootKids.some(n => n.name === 'secret.zip' || n.name === 'secret.7z');
            }""")
            if moved_ok:
                break
            page.wait_for_timeout(200)
        check("batch move moves all selected items", bool(moved_ok))

        check("no uncaught page errors", not errors, " | ".join(errors[:3]))
        page.screenshot(path=str(SHOTS / "iteration-browser.png"), full_page=False)
        browser.close()

    passed = sum(1 for _, ok in results if ok)
    print("\n%d/%d checks passed" % (passed, len(results)))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
