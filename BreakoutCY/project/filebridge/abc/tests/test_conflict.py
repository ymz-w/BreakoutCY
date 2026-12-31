#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verify name-collision handling on the B side.

Covers the two behaviours the user asked for:
  * renaming onto an existing sibling must FAIL with a clear message
  * uploading a file whose name already exists (without overwrite) must FAIL
    with a message the UI can turn into an overwrite prompt

Both must also leave the existing file untouched.
"""
import json
import os
import shutil
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HOST = os.environ.get("FB_HOST", "127.0.0.1")
PORT = os.environ.get("FB_PORT", "8070")
API = "http://%s:%s" % (HOST, PORT)

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def call(method, path, payload=None, raw=None, ctype="application/json"):
    """Return (status, parsed-or-text). Never raises on HTTP errors."""
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
    elif raw is not None:
        data = raw
    req = urllib.request.Request(API + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read().decode("utf-8", "replace")
            return resp.status, body
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def as_json(text):
    try:
        return json.loads(text)
    except ValueError:
        return None


def main():
    base = Path(tempfile.mkdtemp(prefix="fb-conflict-"))
    try:
        (base / "a.txt").write_text("aaa", encoding="utf-8")
        (base / "b.txt").write_text("bbb", encoding="utf-8")
        sub = base / "folder"
        sub.mkdir()

        # ------------------------------------------------ rename collision
        status, text = call("POST", "/api/rename",
                            {"path": str(base / "a.txt"), "name": "b.txt"})
        body = as_json(text) or {}
        check("rename collision is rejected", status >= 400, "status=%s" % status)
        check("rename collision explains itself",
              bool(body.get("error")), repr(text[:120]))
        print("       rename error: %s" % body.get("error", text[:80]))
        check("rename collision left the source in place", (base / "a.txt").is_file())
        check("rename collision did not touch the target",
              (base / "b.txt").read_text(encoding="utf-8") == "bbb")

        # Renaming onto a FOLDER must be refused too.
        status, text = call("POST", "/api/rename",
                            {"path": str(base / "a.txt"), "name": "folder"})
        body = as_json(text) or {}
        check("rename onto a folder is rejected", status >= 400, "status=%s" % status)
        check("folder untouched by refused rename", sub.is_dir())

        # A case-insensitive collision must also be caught on Windows.
        status, text = call("POST", "/api/rename",
                            {"path": str(base / "a.txt"), "name": "B.TXT"})
        check("rename collision is case-insensitive on Windows",
              status >= 400, "status=%s" % status)
        check("case collision left the original",
              (base / "b.txt").read_text(encoding="utf-8") == "bbb")

        # Sanity: a genuinely new name still works.
        status, text = call("POST", "/api/rename",
                            {"path": str(base / "a.txt"), "name": "c.txt"})
        check("rename to a free name succeeds", status == 200, "status=%s" % status)
        check("renamed file exists", (base / "c.txt").is_file())
        check("old name is gone", not (base / "a.txt").exists())

        # ------------------------------------------------ upload collision
        status, text = call("PUT",
                            "/api/upload?path=%s&name=b.txt" % urllib.parse.quote(str(base)),
                            raw="NEWCONTENT".encode("utf-8"),
                            ctype="application/octet-stream")
        body = as_json(text) or {}
        check("upload collision is rejected", status >= 400, "status=%s" % status)
        check("upload collision explains itself",
              bool(body.get("error")), repr(text[:120]))
        print("       upload error: %s" % body.get("error", text[:80]))
        check("upload collision did NOT overwrite",
              (base / "b.txt").read_text(encoding="utf-8") == "bbb")

        # Uploading over a FOLDER must be refused.
        status, text = call("PUT",
                            "/api/upload?path=%s&name=folder" % urllib.parse.quote(str(base)),
                            raw=b"x", ctype="application/octet-stream")
        check("upload onto a folder is rejected", status >= 400, "status=%s" % status)

        # ---- explicit overwrite=1 is the documented escape hatch ---------
        status, text = call("PUT",
                            "/api/upload?path=%s&name=b.txt&overwrite=1"
                            % urllib.parse.quote(str(base)),
                            raw="NEWCONTENT".encode("utf-8"),
                            ctype="application/octet-stream")
        check("explicit overwrite=1 succeeds", status == 200, "status=%s" % status)
        check("overwrite=1 actually replaced the bytes",
              (base / "b.txt").read_text(encoding="utf-8") == "NEWCONTENT")

        # A fresh name uploads without any prompt.
        status, text = call("PUT",
                            "/api/upload?path=%s&name=fresh.txt" % urllib.parse.quote(str(base)),
                            raw=b"fresh", ctype="application/octet-stream")
        check("upload with a free name succeeds", status == 200, "status=%s" % status)
        check("fresh file written", (base / "fresh.txt").read_bytes() == b"fresh")

    finally:
        shutil.rmtree(base, ignore_errors=True)

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    import urllib.parse  # noqa: E402  (used above)
    sys.exit(main())
