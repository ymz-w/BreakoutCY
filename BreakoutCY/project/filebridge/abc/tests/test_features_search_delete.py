#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""B/C server checks for deep search and batch delete (in-process, ephemeral port).

Run: python test_features_search_delete.py
"""
import importlib.util
import json
import pathlib
import shutil
import sys
import tempfile
import threading
import urllib.parse
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
PC_B = HERE.parent / "server-B"
sys.path.insert(0, str(PC_B))
spec = importlib.util.spec_from_file_location("fb_server_features", str(PC_B / "FileBridge-Server.pyw"))
fb_server = importlib.util.module_from_spec(spec)
sys.modules["fb_server_features"] = fb_server
spec.loader.exec_module(fb_server)

checks = []


def check(name, ok, detail=""):
    checks.append(bool(ok))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def main():
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="fb-features-", dir=str(HERE)))
    srv = None
    try:
        (tmp / "top-match.txt").write_text("x", encoding="utf-8")
        d1 = tmp / "level-one"
        d1.mkdir()
        (d1 / "hit-1.txt").write_text("1", encoding="utf-8")
        d2 = d1 / "level-two"
        d2.mkdir()
        (d2 / "hit-2.txt").write_text("2", encoding="utf-8")
        d3 = d2 / "level-three"
        d3.mkdir()
        (d3 / "hit-3.txt").write_text("3", encoding="utf-8")

        for depth, expected, label in [
            (0, [], "depth 0 only checks the starting folder"),
            (2, ["hit-1.txt", "hit-2.txt"], "depth 2 reaches two folder levels down"),
            (3, ["hit-1.txt", "hit-2.txt", "hit-3.txt"], "depth 3 reaches the third level"),
        ]:
            res = fb_server.search_dir(str(tmp), "hit", depth)
            names = sorted(e["name"] for e in res["entries"])
            check("server search: " + label, names == expected, names)
        hit = fb_server.search_dir(str(tmp), "hit", 2)["entries"][0]
        check("server search hits carry searchParent", "searchParent" in hit and hit["searchParent"], hit)
        check("empty query returns no hits", fb_server.search_dir(str(tmp), "  ", 5)["entries"] == [])
        check("depth is clamped to 20",
              fb_server.search_dir(str(tmp), "hit", 999)["depth"] == 20)

        cfg = dict(fb_server.DEFAULT_CONFIG)
        cfg["_devices_file"] = str(tmp / "devices.json")
        cfg["allow_delete"] = True
        cfg["open_dry_run"] = True
        srv = fb_server.Server(("127.0.0.1", 0), fb_server.Handler, cfg)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        port = srv.server_address[1]

        def call(method, path, payload=None):
            data = json.dumps(payload).encode("utf-8") if payload is not None else None
            req = urllib.request.Request("http://127.0.0.1:%d%s" % (port, path), data=data, method=method)
            if data is not None:
                req.add_header("Content-Type", "application/json")
            with urllib.request.urlopen(req, timeout=10) as resp:
                return json.loads(resp.read().decode("utf-8"))

        res = call("GET", "/api/search?path=" + urllib.parse.quote(str(tmp)) + "&q=hit&depth=2")
        check("HTTP /api/search returns deep matches", res.get("ok") and len(res["entries"]) == 2)
        info = call("GET", "/api/info")
        check("/api/info advertises deep-search + batch-delete + /api/search",
              "deep-search" in info.get("features", []) and
              "batch-delete" in info.get("features", []) and
              "/api/search" in info.get("endpoints", []))

        for n in ("a.txt", "b.txt", "c.txt"):
            (tmp / n).write_text(n, encoding="utf-8")
        res = call("POST", "/api/delete", {
            "paths": [str(tmp / "a.txt"), str(tmp / "b.txt"), str(tmp / "c.txt"), str(d1)]
        })
        check("batch delete removes all siblings and a folder subtree in one request",
              res.get("deleted") == 4 and res.get("failed") == 0 and
              not d1.exists() and not (tmp / "a.txt").exists(), res)
        (tmp / "keep.txt").write_text("k", encoding="utf-8")
        res = call("POST", "/api/delete", {"paths": [str(tmp / "keep.txt"), str(tmp)[:3]]})
        check("a refused root path does not abort the other items and is reported per item",
              res.get("deleted") == 1 and res.get("failed") == 1 and
              any("根目录" in (x.get("error") or "") for x in res.get("results", [])), res)
        res = call("POST", "/api/delete", {"paths": [str(tmp / "missing.txt")]})
        check("missing path is reported as failure", res.get("deleted") == 0 and res.get("failed") == 1, res)
    finally:
        if srv is not None:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
        shutil.rmtree(tmp, ignore_errors=True)
    print("\n%d/%d checks passed" % (sum(checks), len(checks)))
    return 0 if all(checks) else 1


if __name__ == "__main__":
    raise SystemExit(main())
