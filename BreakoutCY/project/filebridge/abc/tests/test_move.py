#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verify the FileBridge "move to directory" feature.

Two layers:

  * /api/move on the running B-side server, exercised over plain HTTP with a
    temporary sandbox tree, so the edge cases are provable without a browser;
  * the A-side UI, driven in a real browser against the real file:// page,
    asserting the destination picker is INLINE (never a modal dialog) --
    popups do not render on device A.

Run the server first:
    Start-Process pythonw -ArgumentList 'FileBridge-Server.pyw' `
        -WorkingDirectory '<workspace>\\project\\filebridge\\abc\\server-B'
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()
SHOTS = BASE / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

HOST = os.environ.get("FB_HOST", "127.0.0.1")
PORT = os.environ.get("FB_PORT", "8070")
API = "http://%s:%s" % (HOST, PORT)

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def post(path, payload):
    """POST JSON and return (status, parsed-body)."""
    req = urllib.request.Request(
        API + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            return exc.code, json.loads(raw or "{}")
        except ValueError:
            return exc.code, {"raw": raw}


def launch(pw):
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


# ------------------------------------------------------------------ server
def server_checks(root):
    """Exercise /api/move against a disposable tree under `root`."""
    src = root / "src"
    dst = root / "dst"
    src.mkdir()
    dst.mkdir()

    # ---------------------------------------------------------- happy path
    f1 = src / "a.txt"
    f1.write_text("hello", encoding="utf-8")
    status, body = post("/api/move", {"paths": [str(f1)], "to": str(dst)})
    check("move single file -> 200", status == 200, "status=%s body=%s" % (status, body))
    check("move reports moved=1", body.get("moved") == 1, str(body.get("moved")))
    check("source no longer exists", not f1.exists())
    check("destination now exists", (dst / "a.txt").exists())
    check("content preserved", (dst / "a.txt").read_text(encoding="utf-8") == "hello")
    check("newPath returned",
          (body.get("results") or [{}])[0].get("newPath") == str(dst / "a.txt"),
          str((body.get("results") or [{}])[0].get("newPath")))

    # ------------------------------------------------------ folder + rename
    sub = src / "folder"
    sub.mkdir()
    (sub / "inner.txt").write_text("x", encoding="utf-8")
    status, body = post("/api/move",
                        {"paths": [str(sub)], "to": str(dst), "name": "renamed"})
    check("move folder with rename", body.get("moved") == 1, str(body))
    check("folder moved under new name",
          (dst / "renamed" / "inner.txt").exists() and not sub.exists())

    # --------------------------------------------- nonexistent destination
    status, body = post("/api/move",
                        {"paths": [str(dst / "a.txt")], "to": str(root / "nope")})
    check("missing destination rejected", status >= 400 or body.get("ok") is False,
          "status=%s body=%s" % (status, body))
    check("rejected move left the file alone", (dst / "a.txt").exists())

    # ----------------------------------------------- destination not a dir
    status, body = post("/api/move",
                        {"paths": [str(dst / "a.txt")], "to": str(dst / "a.txt")})
    check("file as destination rejected", status >= 400 or body.get("ok") is False,
          "status=%s body=%s" % (status, body))

    # ---------------------------------------------------- folder into self
    into = root / "self"
    (into / "child").mkdir(parents=True)
    status, body = post("/api/move",
                        {"paths": [str(into)], "to": str(into / "child")})
    check("folder into itself refused", body.get("moved") == 0, str(body))
    check("folder into itself: item flagged",
          (body.get("results") or [{}])[0].get("ok") is False, str(body))
    check("folder into itself: tree intact", (into / "child").exists())

    # -------------------------------------------------------- name collision
    collide = root / "collide"
    collide.mkdir()
    (collide / "dup.txt").write_text("old", encoding="utf-8")
    (dst / "dup.txt").write_text("existing", encoding="utf-8")
    status, body = post("/api/move",
                        {"paths": [str(collide / "dup.txt")], "to": str(dst)})
    check("same-name collision refused", body.get("moved") == 0, str(body))
    check("collision did not overwrite",
          (dst / "dup.txt").read_text(encoding="utf-8") == "existing")
    check("collision left the source", (collide / "dup.txt").exists())

    # ----------------------------------------------------------- drive root
    status, body = post("/api/move", {"paths": ["D:\\"], "to": str(dst)})
    check("drive root refused", body.get("moved") == 0, str(body))

    # ------------------------------------------ source == destination folder
    same = root / "same"
    same.mkdir()
    (same / "stay.txt").write_text("s", encoding="utf-8")
    status, body = post("/api/move",
                        {"paths": [str(same / "stay.txt")], "to": str(same)})
    check("moving into its own folder refused", body.get("moved") == 0, str(body))
    check("same-folder move left the file", (same / "stay.txt").exists())

    # ------------------------------------- partial batch: one bad, one good
    batch = root / "batch"
    batch.mkdir()
    (batch / "ok.txt").write_text("ok", encoding="utf-8")
    (batch / "clash.txt").write_text("new", encoding="utf-8")
    (dst / "clash.txt").write_text("old", encoding="utf-8")
    status, body = post("/api/move",
                        {"paths": [str(batch / "ok.txt"), str(batch / "clash.txt")],
                         "to": str(dst)})
    check("batch reports moved=1", body.get("moved") == 1, str(body))
    check("batch: good item moved", (dst / "ok.txt").exists())
    check("batch: bad item stayed", (batch / "clash.txt").exists())
    check("batch: per-item results",
          len(body.get("results") or []) == 2, str(body.get("results")))

    # ------------------------------------------------------ missing paths
    status, body = post("/api/move", {"paths": [], "to": str(dst)})
    check("empty paths rejected", status >= 400 or body.get("ok") is False,
          "status=%s body=%s" % (status, body))

    status, body = post("/api/move", {"paths": [str(dst / "a.txt")], "to": ""})
    check("empty destination rejected", status >= 400 or body.get("ok") is False,
          "status=%s body=%s" % (status, body))

    # -------------------------------------------------- missing source item
    status, body = post("/api/move",
                        {"paths": [str(root / "ghost.txt")], "to": str(dst)})
    check("missing source flagged per item", body.get("moved") == 0, str(body))


# ---------------------------------------------------------------------- ui
def ui_checks():
    """Drive the real page: the picker must be inline and must really move."""
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        page.set_default_timeout(15000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="domcontentloaded")
        page.wait_for_timeout(900)

        # The picker markup is only meaningful when a move op is open; drive
        # it against a stubbed API so the UI can be asserted without a server
        # round trip, then confirm the request it builds.
        page.evaluate("""() => {
            window.__calls = [];
            WH.Api.move = function (paths, to, name) {
                window.__calls.push({paths: paths, to: to, name: name});
                return Promise.resolve({ok: true, moved: 1,
                    results: [{path: paths[0], ok: true, newPath: to + '\\\\x'}]});
            };
            WH.Api.list = function (path) {
                return Promise.resolve({
                    path: path || 'D:\\\\work',
                    parent: path ? 'D:\\\\' : null,
                    entries: [
                        {name: 'sub', path: (path || 'D:\\\\work') + '\\\\sub', type: 'folder'},
                        {name: 'note.txt', path: (path || 'D:\\\\work') + '\\\\note.txt', type: 'file'}
                    ]
                });
            };
            WH.UI.seg = 'b';
            WH.UI.bPath = 'D:\\\\work';
            WH.UI.connected = true;
            WH.UI.entries = [{name: 'a.txt', path: 'D:\\\\work\\\\a.txt', type: 'file'}];
            WH.UI.renderList();
        }""")
        page.wait_for_timeout(400)

        # Open the row's inline action set, then the move picker.
        page.evaluate("""() => {
            WH.UI.moveEntry(WH.UI.entries[0]);
        }""")
        page.wait_for_timeout(600)

        check("move picker is inline",
              page.locator("#list .row-ops.move").count() > 0,
              "bars=%d" % page.locator("#list .row-ops.move").count())
        check("move used NO modal dialog",
              page.locator(".modal.open").count() == 0,
              "modals=%d" % page.locator(".modal.open").count())
        check("picker shows current folder",
              "D:\\work" in (page.locator("#list .row-ops.move .ops-path").first.inner_text() or ""))
        check("picker lists child folders",
              page.locator("#list .row-ops.move .ops-dir").count() >= 1,
              "dirs=%d" % page.locator("#list .row-ops.move .ops-dir").count())
        check("picker hides files",
              page.locator("#list .row-ops.move .ops-dir:has-text('note.txt')").count() == 0)
        check("picker offers 移到这里 and 取消",
              page.locator("#list .row-ops.move button:has-text('移到这里')").count() > 0
              and page.locator("#list .row-ops.move button:has-text('取消')").count() > 0)
        check("no 全屏弹窗 for move",
              page.locator(".sheet.open, .overlay.open").count() == 0)
        page.screenshot(path=str(SHOTS / "move-picker-inline.png"))

        # A folder cannot be dropped into itself: picker must disable it.
        page.evaluate("""() => {
            WH.UI.entries = [{name: 'work', path: 'D:\\\\work', type: 'folder'}];
            WH.UI.moveEntry(WH.UI.entries[0]);
        }""")
        page.wait_for_timeout(600)
        check("cannot move a folder into itself",
              page.locator("#list .row-ops.move button:has-text('移到这里')").first.is_disabled())

        # Back to a movable file: descend into a child, then move.
        page.evaluate("""() => {
            WH.UI.entries = [{name: 'a.txt', path: 'D:\\\\work\\\\a.txt', type: 'file'}];
            WH.UI.moveEntry(WH.UI.entries[0]);
        }""")
        page.wait_for_timeout(600)
        page.locator("#list .row-ops.move .ops-dir").first.click()
        page.wait_for_timeout(600)
        check("descending updates the path",
              "sub" in (page.locator("#list .row-ops.move .ops-path").first.inner_text() or ""),
              page.locator("#list .row-ops.move .ops-path").first.inner_text())

        page.locator("#list .row-ops.move button:has-text('移到这里')").first.click()
        page.wait_for_timeout(700)
        calls = page.evaluate("() => window.__calls")
        check("move called the API once", len(calls) == 1, str(calls))
        if calls:
            check("move sent the picked destination",
                  calls[0]["to"].endswith("sub"), str(calls[0]))
            check("move sent the entry path",
                  calls[0]["paths"] == ["D:\\work\\a.txt"], str(calls[0]))
        check("move used NO modal dialog (after commit)",
              page.locator(".modal.open").count() == 0)

        # Cancel must close the picker without moving anything.
        page.evaluate("""() => {
            window.__calls = [];
            WH.UI.entries = [{name: 'a.txt', path: 'D:\\\\work\\\\a.txt', type: 'file'}];
            WH.UI.moveEntry(WH.UI.entries[0]);
        }""")
        page.wait_for_timeout(600)
        page.locator("#list .row-ops.move button:has-text('取消')").first.click()
        page.wait_for_timeout(500)
        check("cancel closes the picker",
              page.locator("#list .row-ops.move").count() == 0)
        check("cancel moved nothing",
              page.evaluate("() => window.__calls.length") == 0)

        # Server-side refusal must surface inside the inline bar, not a popup.
        page.evaluate("""() => {
            WH.Api.move = function () {
                return Promise.resolve({ok: true, moved: 0,
                    results: [{path: 'p', ok: false, error: '目标处已有同名项目'}]});
            };
            WH.UI.entries = [{name: 'a.txt', path: 'D:\\\\work\\\\a.txt', type: 'file'}];
            WH.UI.moveEntry(WH.UI.entries[0]);
        }""")
        page.wait_for_timeout(600)
        page.locator("#list .row-ops.move button:has-text('移到这里')").first.click()
        page.wait_for_timeout(700)
        check("server refusal shown inline",
              page.locator("#list .row-ops .ops-msg").count() > 0,
              page.locator("#list .row-ops .ops-msg").first.inner_text()
              if page.locator("#list .row-ops .ops-msg").count() else "")
        check("refusal used NO modal dialog",
              page.locator(".modal.open").count() == 0)
        page.screenshot(path=str(SHOTS / "move-refusal-inline.png"))

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()


def local_checks():
    """Run the IndexedDB (本机文件) move tests, which are written in Node.

    DB.move() is JavaScript running against IndexedDB, so it cannot be
    exercised from this file directly. test_move_local.js loads the real
    js/db.js against an in-memory IndexedDB stub and asserts the same rules
    the B-side server enforces.
    """
    node = os.environ.get("FB_NODE") or shutil.which("node")
    if not node:
        cand = Path(os.path.expandvars(
            r"%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime"
            r"\dependencies\node\bin\node.exe"))
        if cand.is_file():
            node = str(cand)
    if not node:
        check("local move: node available", False, "node not found")
        return

    script = BASE / "test_move_local.js"
    if not script.is_file():
        check("local move: script present", False, str(script))
        return

    proc = subprocess.run([node, str(script)], cwd=str(BASE),
                          capture_output=True, text=True, encoding="utf-8",
                          errors="replace")
    out = (proc.stdout or "") + (proc.stderr or "")
    for line in out.splitlines():
        if line.startswith(("PASS  ", "FAIL  ")):
            check("local: " + line[6:].strip(), line.startswith("PASS"))
        elif "checks passed" in line:
            check("local move suite completed", proc.returncode == 0, line.strip())


def main():
    root = Path(tempfile.mkdtemp(prefix="fb-move-"))
    try:
        server_checks(root)
    finally:
        shutil.rmtree(root, ignore_errors=True)

    local_checks()
    ui_checks()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
